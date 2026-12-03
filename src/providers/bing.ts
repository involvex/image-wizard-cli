import type {
  GenerateImagesParams,
  GenerateImagesResult,
  ImageProvider,
} from "./types";
import path from "path";
import fs from "fs";

const BING_CREATE_URL = "https://www.bing.com/images/create";
const POLL_TIMEOUT_MS = 300_000;
const OVERALL_TIMEOUT_MS = 360_000;
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0",
  Accept:
    "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
  "Accept-Language": "en-US,en;q=0.9",
  "Accept-Encoding": "gzip, deflate",
  Connection: "keep-alive",
  "Upgrade-Insecure-Requests": "1",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Cache-Control": "max-age=0",
};

export class BingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BingError";
  }
}

export class BingBlockedError extends BingError {
  constructor(message = "Prompt is being reviewed or blocked") {
    super(message);
    this.name = "BingBlockedError";
  }
}

export class BingLanguageError extends BingError {
  constructor(message = "Language is not supported by Bing yet") {
    super(message);
    this.name = "BingLanguageError";
  }
}

export class BingOutOfBoostsError extends BingError {
  constructor(
    message = "Out of boosts — try again later or use a different account",
  ) {
    super(message);
    this.name = "BingOutOfBoostsError";
  }
}

export class BingTimeoutError extends BingError {
  constructor(message = "Waiting for results timed out") {
    super(message);
    this.name = "BingTimeoutError";
  }
}

export type BingFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface BingDeps {
  fetch?: BingFetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  writeFile?: (filePath: string, data: Buffer) => void;
  mkdir?: (dirPath: string) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Extract TSE image URLs from a Bing results HTML fragment. */
export function parseImageUrls(html: string): string[] {
  const matches = html.matchAll(/src="https:\/\/tse([^"]+)"/g);
  const urls: string[] = [];
  for (const match of matches) {
    urls.push(`https://tse${match[1].split("?w=")[0]}`);
  }
  return urls;
}

/** Build a Windows-safe JPEG filename from a Bing image URL. */
export function sanitizeFilename(imageUrl: string): string {
  let pathname: string;
  try {
    pathname = new URL(imageUrl).pathname;
  } catch {
    pathname = imageUrl.split("?")[0] ?? imageUrl;
  }
  const idPart = pathname.includes("/id/")
    ? pathname.split("/id/").pop()!
    : path.basename(pathname);
  return `${idPart.replace(/[<>:"/\\|?*]/g, "_")}.jpeg`;
}

/** Return a typed Bing error message if the HTML signals a known failure. */
export function detectPromptError(text: string): BingError | null {
  const lower = text.toLowerCase();
  if (
    lower.includes("out of boosts") ||
    lower.includes("you've run out of boosts") ||
    lower.includes("no boosts remaining") ||
    lower.includes("boosts have been used")
  ) {
    return new BingOutOfBoostsError();
  }
  if (lower.includes("being reviewed") || lower.includes("has been blocked")) {
    return new BingBlockedError();
  }
  if (lower.includes("image creator in more languages")) {
    return new BingLanguageError();
  }
  return null;
}

/** Parse the async result id from a Location redirect header. */
export function extractResultId(location: string): string {
  const cleaned = location.replace("&nfy=1", "");
  const id = cleaned.split("id=").pop();
  if (!id) {
    throw new BingError("No result id in Location header");
  }
  return id;
}

function getSetCookieValues(headers: Headers): string[] {
  const headersWithSetCookie = headers as Headers & {
    getSetCookie?: () => string[];
  };
  if (typeof headersWithSetCookie.getSetCookie === "function") {
    return headersWithSetCookie.getSetCookie();
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

class CookieJar {
  private cookies = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [name, value] of Object.entries(initial)) {
      this.cookies.set(name, value);
    }
  }

  absorb(headers: Headers): void {
    for (const raw of getSetCookieValues(headers)) {
      const pair = raw.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name) {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function log(quiet: boolean, message: string): void {
  if (!quiet) {
    console.error(`[Bing] ${message}`);
  }
}

async function createRequest(
  fetchImpl: BingFetch,
  jar: CookieJar,
  prompt: string,
  encodedPrompt: string,
  rt: 3 | 4,
): Promise<Response> {
  const body = new URLSearchParams({ q: prompt, qs: "ds" });
  const response = await fetchImpl(
    `${BING_CREATE_URL}?q=${encodedPrompt}&rt=${rt}&FORM=GENCRE`,
    {
      method: "POST",
      redirect: "manual",
      headers: {
        ...BROWSER_HEADERS,
        Cookie: jar.header(),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
  );
  jar.absorb(response.headers);
  return response;
}

async function generateCycle(
  prompt: string,
  jar: CookieJar,
  deps: Required<Pick<BingDeps, "fetch" | "sleep" | "now">> & {
    quiet: boolean;
  },
): Promise<string[]> {
  const { fetch: fetchImpl, sleep, now, quiet } = deps;
  const encodedPrompt = encodeURIComponent(prompt);

  log(quiet, "Establishing session...");
  const session = await fetchImpl(BING_CREATE_URL, {
    method: "GET",
    headers: {
      ...BROWSER_HEADERS,
      Cookie: jar.header(),
    },
  });
  jar.absorb(session.headers);
  log(quiet, `Session established, status: ${session.status}`);

  let response = await createRequest(fetchImpl, jar, prompt, encodedPrompt, 4);
  let bodyText = await response.text();
  let promptError = detectPromptError(bodyText);
  if (promptError) {
    throw promptError;
  }

  if (response.status !== 302) {
    log(quiet, `rt=4 returned ${response.status}; retrying with rt=3`);
    response = await createRequest(fetchImpl, jar, prompt, encodedPrompt, 3);
    bodyText = await response.text();
    promptError = detectPromptError(bodyText);
    if (promptError) {
      throw promptError;
    }
  }

  if (response.status !== 302) {
    throw new BingError(
      `Request to Bing failed (expected redirect). Status: ${response.status}`,
    );
  }

  const location = response.headers.get("Location");
  if (!location) {
    throw new BingError("No Location header in response");
  }

  const resultId = extractResultId(location);
  const resultsUrl = `${BING_CREATE_URL}/async/results/${resultId}?q=${encodedPrompt}`;
  log(quiet, `Awaiting generation (id=${resultId})...`);

  const pollStart = now();
  let pollHtml = "";
  while (true) {
    if (now() - pollStart > POLL_TIMEOUT_MS) {
      throw new BingTimeoutError();
    }

    const pollResponse = await fetchImpl(resultsUrl, {
      method: "GET",
      headers: {
        ...BROWSER_HEADERS,
        Cookie: jar.header(),
      },
    });
    jar.absorb(pollResponse.headers);

    if (pollResponse.status !== 200) {
      throw new BingError(
        `Exception while waiting for image generation (status ${pollResponse.status})`,
      );
    }

    pollHtml = await pollResponse.text();
    const pollError = detectPromptError(pollHtml);
    if (pollError) {
      throw pollError;
    }

    if (
      pollHtml &&
      !pollHtml.includes("errorMessage") &&
      pollHtml.length > 100
    ) {
      break;
    }

    await sleep(1000);
  }

  const urls = parseImageUrls(pollHtml);
  if (urls.length === 0) {
    throw new BingError("No new images were generated for this cycle");
  }
  return urls;
}

async function saveImages(
  urls: string[],
  outputDir: string,
  jar: CookieJar,
  deps: Required<Pick<BingDeps, "fetch" | "writeFile" | "mkdir">> & {
    quiet: boolean;
  },
): Promise<string[]> {
  const { fetch: fetchImpl, writeFile, mkdir, quiet } = deps;
  mkdir(outputDir);

  const saved: string[] = [];
  for (const imageUrl of urls) {
    const imageResponse = await fetchImpl(imageUrl, {
      method: "GET",
      headers: {
        ...BROWSER_HEADERS,
        Cookie: jar.header(),
      },
    });
    jar.absorb(imageResponse.headers);

    if (!imageResponse.ok) {
      throw new BingError(
        `Exception while saving image (status ${imageResponse.status})`,
      );
    }

    const filename = sanitizeFilename(imageUrl);
    const filepath = path.join(outputDir, filename);
    const buffer = Buffer.from(await imageResponse.arrayBuffer());
    writeFile(filepath, buffer);
    saved.push(filepath);
    log(quiet, `Saved image ${filename}`);
  }
  return saved;
}

export class BingProvider implements ImageProvider {
  constructor(private readonly deps: BingDeps = {}) {}

  async generate(params: GenerateImagesParams): Promise<GenerateImagesResult> {
    const quiet = params.quiet !== false;
    const fetchImpl = this.deps.fetch ?? globalThis.fetch.bind(globalThis);
    const sleep = this.deps.sleep ?? defaultSleep;
    const now = this.deps.now ?? Date.now;
    const writeFile =
      this.deps.writeFile ??
      ((filePath: string, data: Buffer) => {
        fs.writeFileSync(filePath, data);
      });
    const mkdir =
      this.deps.mkdir ??
      ((dirPath: string) => {
        fs.mkdirSync(dirPath, { recursive: true });
      });

    const overallStart = now();
    const jar = new CookieJar({
      _U: params.authCookieU,
      SRCHHPGUSR: params.authCookieSrchhpgusr,
    });

    try {
      const collected: string[] = [];
      let cycle = 0;

      while (collected.length < params.numImages) {
        if (now() - overallStart > OVERALL_TIMEOUT_MS) {
          throw new BingTimeoutError("Timed out after 6 minutes");
        }

        cycle += 1;
        log(quiet, `Starting cycle ${cycle}`);
        const urls = await generateCycle(params.prompt, jar, {
          fetch: fetchImpl,
          sleep,
          now,
          quiet,
        });
        collected.push(...urls);
      }

      const toSave = collected.slice(0, params.numImages);
      const images = await saveImages(toSave, params.outputDir, jar, {
        fetch: fetchImpl,
        writeFile,
        mkdir,
        quiet,
      });

      return { success: true, images };
    } catch (error: unknown) {
      const message =
        error instanceof Error ? error.message : "An unknown error occurred";
      log(quiet, message);
      return { success: false, error: message };
    }
  }
}

const defaultProvider = new BingProvider();

/** Generate images via the native Bing Image Creator provider. */
export async function generateImages(
  params: GenerateImagesParams,
  deps?: BingDeps,
): Promise<GenerateImagesResult> {
  const provider = deps ? new BingProvider(deps) : defaultProvider;
  return provider.generate(params);
}
