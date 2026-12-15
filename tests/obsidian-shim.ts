// Test-only stand-in: production bundles always use the real Obsidian module.
export async function requestUrl(options: { url: string; method: string; headers: Record<string, string>; body?: string }) {
  const response = await fetch(options.url, { method: options.method, headers: options.headers, body: options.body });
  return { status: response.status, json: await response.json() };
}
export class TFile {
  stat: { size: number };
  extension: string;
  constructor(public path: string, public data: Uint8Array) {
    this.stat = { size: data.length }; this.extension = path.split('.').pop()!;
  }
}
export class App {}
export const normalizePath = (path: string) => path;
