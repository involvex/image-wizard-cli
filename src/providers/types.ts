export interface GenerateImagesParams {
  prompt: string;
  numImages: number;
  outputDir: string;
  authCookieU: string;
  authCookieSrchhpgusr: string;
  quiet?: boolean;
}

export interface GenerateImagesResult {
  success: boolean;
  images?: string[];
  error?: string;
}

/** Shared contract for Bing and future Cloudflare / Pollinations backends. */
export interface ImageProvider {
  generate(params: GenerateImagesParams): Promise<GenerateImagesResult>;
}
