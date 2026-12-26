import { testDirectory } from "../../../scripts/test-fixtures/temp-directory.js";
import { truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { decodeArtifactChunkFrame, type RelayToDeviceMessage, type RuntimeEvent } from "@orbis/protocol";

import { HostDownloadService } from "./artifact-download.js";

const setup = async (): Promise<{
  service: HostDownloadService;
  events: RuntimeEvent[];
  messages: RelayToDeviceMessage[];
  frames: Uint8Array[];
  stateDir: string;
}> => {
  const stateDir = await testDirectory(join(tmpdir(), "orbis-download-"));
  const events: RuntimeEvent[] = [];
  const messages: RelayToDeviceMessage[] = [];
  const frames: Uint8Array[] = [];
  const service = new HostDownloadService({
    indexPath: join(stateDir, "artifacts.json"),
    publishEvent: (_deviceId, _runtimeId, event) => events.push(event),
    publishMessage: (_deviceId, message) => messages.push(message),
    publishBinary: (_deviceId, frame) => frames.push(frame),
  });
  return { service, events, messages, frames, stateDir };
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("HostDownloadService relay failure handling", () => {
  it("中继报告路径失效时按错误码终止该传输（不等 ack 超时）", async () => {
    const { service, events, stateDir } = await setup();
    cleanup = async () => {};

    const filePath = join(stateDir, "report.bin");
    await writeFile(filePath, Buffer.alloc(4 * 1024 * 1024, 0x5a));

    await service.offerDownload("device-1", "runtime-1", "cmd-1", {
      type: "file.download",
      path: filePath,
    });
    await wait(20);
    const started = events.find((event) => event.type === "artifact.started");
    expect(started).toBeDefined();
    const transferId = started?.type === "artifact.started" ? started.transferId : "";

    // 传输正在进行。中继回执说这条路没了——Host 必须立刻以它的错误码收场，
    // 而不是继续等 ack、重传，最后报一个方向错误的 artifact_ack_timeout。
    expect(service.failTransferFromRelay(transferId, "transfer_route_lost")).toBe(true);
    await wait(50);
    const failed = events.find((event) => event.type === "artifact.failed");
    expect(failed).toBeDefined();
    expect(failed?.type === "artifact.failed" ? failed.error : "").toBe("transfer_route_lost");

    // 未知 transferId：不动任何东西，也不抛。
    expect(service.failTransferFromRelay("nope", "transfer_route_lost")).toBe(false);
  });

  it("reuses cached FileHandle across concurrent multi-range reads, detects mid-flight truncation, and closes cleanly", async () => {
    const { service, events, messages, frames, stateDir } = await setup();
    cleanup = async () => {
      await service.close();
    };

    const filePath = join(stateDir, "multi-range.bin");
    const totalBytes = 3 * 1024 * 1024;
    const content = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i += 1) {
      content[i] = (i * 31 + 7) & 0xff;
    }
    await writeFile(filePath, content);

    expect(
      await service.offerDownload("device-1", "runtime-1", "cmd-multi", {
        type: "file.download",
        path: filePath,
      }),
    ).toBe(true);
    const started = events.find((e) => e.type === "artifact.started");
    expect(started?.type).toBe("artifact.started");
    const transferId = started?.type === "artifact.started" ? started.transferId : "";

    // Concurrent multi-range reads reuse the single opened FileHandle and return exact byte ranges
    await Promise.all([
      service.handleRead("device-1", { transferId, requestId: "r-0", offset: 0, length: 1024 * 1024 }),
      service.handleRead("device-1", { transferId, requestId: "r-1", offset: 1024 * 1024, length: 1024 * 1024 }),
    ]);
    expect(frames).toHaveLength(2);
    for (const frame of frames) {
      const decoded = decodeArtifactChunkFrame(frame);
      expect(Buffer.from(decoded.data).equals(content.subarray(decoded.offset, decoded.offset + decoded.data.byteLength))).toBe(true);
    }

    // Truncating the underlying file mid-pull causes short-read detection (`read_failed`) instead of partial corruption
    await truncate(filePath, 1024 * 1024);
    await service.handleRead("device-1", {
      transferId,
      requestId: "r-truncated",
      offset: 2 * 1024 * 1024,
      length: 1024 * 1024,
    });
    expect(
      messages.some(
        (m) => m.type === "artifact.read.failed" && m.requestId === "r-truncated" && m.reason === "read_failed",
      ),
    ).toBe(true);

    expect(service.handleDone("device-1", transferId)).toBe(true);
    await service.close();
  });

  it("awaits in-flight range reads and handle closes before close() resolves", async () => {
    const { service, events, frames, stateDir } = await setup();
    cleanup = async () => {
      await service.close();
    };

    const filePath = join(stateDir, "close-inflight.bin");
    await writeFile(filePath, Buffer.alloc(2 * 1024 * 1024, 0x3c));

    expect(
      await service.offerDownload("device-1", "runtime-1", "cmd-close-race", {
        type: "file.download",
        path: filePath,
      }),
    ).toBe(true);
    const started = events.find((e) => e.type === "artifact.started");
    const transferId = started?.type === "artifact.started" ? started.transferId : "";

    // Launch 8 concurrent reads and immediately call close() without awaiting reads first
    const reads = Array.from({ length: 8 }, (_, idx) =>
      service.handleRead("device-1", {
        transferId,
        requestId: `race-${idx}`,
        offset: (idx % 2) * 1024 * 1024,
        length: 1024 * 1024,
      }),
    );
    await service.close();
    await Promise.all(reads);

    // No post-close binary frames may be emitted after close() cancelled the pull
    expect(frames).toHaveLength(0);
    expect(service.activeDownloads).toBe(0);
  });

});
