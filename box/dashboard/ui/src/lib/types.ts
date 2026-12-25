export type Status = "idle" | "running" | "ok" | "empty" | "error";

export interface ProbeResult {
  ok: boolean;
  error?: string;
  status?: number;
  contentType?: string;
  contentLength?: number | string;
  ms?: number;
  m3u8?: { valid: boolean; head: string; variants: number; segments: number };
  note?: string;
  url: string;
  finalUrl: string;
}

export interface Stream {
  name: string;
  title: string;
  description: string;
  url: string;
  quality: string;
  size: string;
  headers: Record<string, string> | null;
  needsHeaders: boolean;
  subtitles: number;
  probe?: ProbeResult;
  probing?: boolean;
}

export interface ProviderInfo {
  id: string;
  name: string;
  description: string;
  types: string[];
  manifestUrl: string;
}

export interface Row extends ProviderInfo {
  st: Status;
  ms: number;
  t0: number;
  streams: Stream[];
  error: string;
  cf: string;
  stale: boolean;
  run: number;
}

export type SchemaRow = {
  type: "header" | "info" | "text" | "toggle" | "select";
  key?: string;
  label?: string;
  description?: string;
  placeholder?: string;
  defaultValue?: string | boolean | null;
  options?: { value: string; label: string }[];
};

export type Saved = { value: unknown; masked?: undefined } | { masked: true; length: number; preview: string; value?: undefined };

export interface SettingsProvider {
  name: string;
  schema: SchemaRow[];
  values: Record<string, Saved>;
  cookieKeys: string[];
}

export type Pending = Record<string, string | boolean | null>;
