/// <reference lib="deno.worker" />
import { HasherOptions, hashFileDirect } from "./hasher.ts";
import { verifyZipArchiveIntegrity } from "./zipReader.ts";

export type WorkerRequest =
  | {
    id: number;
    kind: "hashFile";
    filePath: string;
    size?: number;
    options?: HasherOptions;
  }
  | {
    id: number;
    kind: "verifyZip";
    zipPath: string;
    limits?: {
      maxTotalBytes?: number;
      maxEntryBytes?: number;
      requiredEntry?: string;
    };
  };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const req = event.data;
  try {
    if (req.kind === "hashFile") {
      const result = await hashFileDirect(
        req.filePath,
        req.size,
        req.options,
      );
      self.postMessage(
        { id: req.id, ok: true, result } satisfies WorkerResponse,
      );
    } else if (req.kind === "verifyZip") {
      const result = await verifyZipArchiveIntegrity(req.zipPath, req.limits);
      self.postMessage(
        { id: req.id, ok: true, result } satisfies WorkerResponse,
      );
    }
  } catch (err) {
    self.postMessage(
      {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      } satisfies WorkerResponse,
    );
  }
};
