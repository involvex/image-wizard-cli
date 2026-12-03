import {
  BingBlockedError,
  BingOutOfBoostsError,
  detectPromptError,
  generateImages,
  parseImageUrls,
  sanitizeFilename,
  type BingFetch,
} from "./bing";
import { afterEach, describe, expect, test } from "bun:test";
import path from "path";
import os from "os";
import fs from "fs";

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-wizard-bing-"));
  tmpDirs.push(dir);
  return dir;
}

describe("parseImageUrls", () => {
  test("extracts tse URLs and strips width query", () => {
    const html = `
      <img src="https://tse1.mm.bing.net/th/id/OIG.abc123?w=270&h=270" />
      <img src="https://tse4.explicit.bing.net/th/id/OIG.def456?w=270" />
    `;
    expect(parseImageUrls(html)).toEqual([
      "https://tse1.mm.bing.net/th/id/OIG.abc123",
      "https://tse4.explicit.bing.net/th/id/OIG.def456",
    ]);
  });

  test("returns empty array when no matches", () => {
    expect(parseImageUrls("<div>no images</div>")).toEqual([]);
  });
});

describe("sanitizeFilename", () => {
  test("uses /id/ segment and appends .jpeg", () => {
    expect(
      sanitizeFilename("https://tse1.mm.bing.net/th/id/OIG.abc123?w=270"),
    ).toBe("OIG.abc123.jpeg");
  });

  test("replaces Windows-illegal characters and strips query", () => {
    expect(
      sanitizeFilename(
        "https://tse1.mm.bing.net/th/id/OIG.a:b*c|d?w=270&h=270",
      ),
    ).toBe("OIG.a_b_c_d.jpeg");
  });
});

describe("detectPromptError", () => {
  test("detects blocked prompts", () => {
    expect(detectPromptError("This prompt has been blocked")).toBeInstanceOf(
      BingBlockedError,
    );
  });

  test("detects out of boosts", () => {
    expect(
      detectPromptError("Sorry, you're out of boosts for today"),
    ).toBeInstanceOf(BingOutOfBoostsError);
  });

  test("returns null for normal HTML", () => {
    expect(detectPromptError('<img src="https://tse1.example/id/x" />')).toBe(
      null,
    );
  });
});

describe("generateImages", () => {
  test("follows rt=4 redirect, polls, parses, and saves", async () => {
    const outputDir = makeTempDir();
    const calls: string[] = [];
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

    const fetchMock: BingFetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);

      if (
        url === "https://www.bing.com/images/create" &&
        init?.method === "GET"
      ) {
        return new Response("<html>session</html>", { status: 200 });
      }

      if (url.includes("rt=4") && init?.method === "POST") {
        return new Response("redirecting", {
          status: 302,
          headers: {
            Location: "/images/create/async/results/RESULT123?q=test&nfy=1",
          },
        });
      }

      if (url.includes("/async/results/RESULT123")) {
        return new Response(
          `<div>${"x".repeat(80)}<img src="https://tse1.mm.bing.net/th/id/OIG.saved1?w=270" /></div>`,
          { status: 200 },
        );
      }

      if (url.startsWith("https://tse1.mm.bing.net/th/id/OIG.saved1")) {
        return new Response(jpegBytes, { status: 200 });
      }

      return new Response(`unexpected ${url}`, { status: 500 });
    };

    const result = await generateImages(
      {
        prompt: "test sword icon",
        numImages: 1,
        outputDir,
        authCookieU: "abcdefghijklmnopqrstuvwxyz",
        authCookieSrchhpgusr: "SRCHHPGUSR=abc&HV=1234567890",
        quiet: true,
      },
      {
        fetch: fetchMock,
        sleep: async () => undefined,
      },
    );

    expect(result.success).toBe(true);
    expect(result.images).toHaveLength(1);
    expect(result.images?.[0]).toBe(path.join(outputDir, "OIG.saved1.jpeg"));
    expect(fs.existsSync(result.images![0])).toBe(true);
    expect(calls.some(c => c.includes("rt=4"))).toBe(true);
    expect(calls.some(c => c.includes("rt=3"))).toBe(false);
  });

  test("retries with rt=3 when rt=4 is not a redirect", async () => {
    const outputDir = makeTempDir();
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    let sawRt3 = false;

    const fetchMock: BingFetch = async (input, init) => {
      const url = String(input);

      if (
        url === "https://www.bing.com/images/create" &&
        init?.method === "GET"
      ) {
        return new Response("ok", { status: 200 });
      }

      if (url.includes("rt=4") && init?.method === "POST") {
        return new Response("try again", { status: 200 });
      }

      if (url.includes("rt=3") && init?.method === "POST") {
        sawRt3 = true;
        return new Response("ok", {
          status: 302,
          headers: {
            Location: "/images/create/async/results/ID3?q=test",
          },
        });
      }

      if (url.includes("/async/results/ID3")) {
        return new Response(
          `<div>${"y".repeat(80)}<img src="https://tse2.mm.bing.net/th/id/OIG.rt3?w=270" /></div>`,
          { status: 200 },
        );
      }

      if (url.includes("OIG.rt3")) {
        return new Response(jpegBytes, { status: 200 });
      }

      return new Response("nope", { status: 500 });
    };

    const result = await generateImages(
      {
        prompt: "retry prompt",
        numImages: 1,
        outputDir,
        authCookieU: "abcdefghijklmnopqrstuvwxyz",
        authCookieSrchhpgusr: "SRCHHPGUSR=abc&HV=1234567890",
        quiet: true,
      },
      {
        fetch: fetchMock,
        sleep: async () => undefined,
      },
    );

    expect(sawRt3).toBe(true);
    expect(result.success).toBe(true);
    expect(result.images?.[0]).toContain("OIG.rt3.jpeg");
  });

  test("returns blocked error without saving", async () => {
    const outputDir = makeTempDir();

    const fetchMock: BingFetch = async (input, init) => {
      const url = String(input);
      if (
        url === "https://www.bing.com/images/create" &&
        init?.method === "GET"
      ) {
        return new Response("ok", { status: 200 });
      }
      if (init?.method === "POST") {
        return new Response(
          "This prompt has been blocked by the safety system",
          {
            status: 302,
            headers: { Location: "/images/create/async/results/X?q=bad" },
          },
        );
      }
      return new Response("unused", { status: 500 });
    };

    const result = await generateImages(
      {
        prompt: "blocked",
        numImages: 1,
        outputDir,
        authCookieU: "abcdefghijklmnopqrstuvwxyz",
        authCookieSrchhpgusr: "SRCHHPGUSR=abc&HV=1234567890",
        quiet: true,
      },
      {
        fetch: fetchMock,
        sleep: async () => undefined,
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/blocked/i);
    expect(fs.readdirSync(outputDir)).toEqual([]);
  });

  test("returns out-of-boosts error", async () => {
    const outputDir = makeTempDir();

    const fetchMock: BingFetch = async (input, init) => {
      const url = String(input);
      if (
        url === "https://www.bing.com/images/create" &&
        init?.method === "GET"
      ) {
        return new Response("ok", { status: 200 });
      }
      if (init?.method === "POST") {
        return new Response("You're out of boosts for today", {
          status: 200,
        });
      }
      return new Response("unused", { status: 500 });
    };

    const result = await generateImages(
      {
        prompt: "boosted",
        numImages: 1,
        outputDir,
        authCookieU: "abcdefghijklmnopqrstuvwxyz",
        authCookieSrchhpgusr: "SRCHHPGUSR=abc&HV=1234567890",
        quiet: true,
      },
      {
        fetch: fetchMock,
        sleep: async () => undefined,
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/boosts/i);
  });
});
