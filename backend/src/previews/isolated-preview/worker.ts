import { createServer, Socket } from "node:net";
import { chmod, lstat, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { assertPreviewSandbox } from "./sandbox";
import { renderOffice } from "./office-render";
import { OFFICE_DEADLINE_MS, OFFICE_INPUT_LIMIT, officeHeader, officeKindFromMagic } from "./office-contract";
import {
  removePreviewExif, DEADLINE_MS, HEALTH_DEADLINE_MS, INPUT_LIMIT, OUTPUT_LIMIT,
  PREVIEW_SOCKET, previewDemuxer, previewHeader, exactBytes,
} from "./contract";

const DECODERS = "png,mjpeg,webp,gif,h264,hevc,vp8,vp9,av1,libdav1d,mpeg4";
// ffprobe открывает codec contexts всех потоков даже с select_streams v:0.
// FFprobe и FFmpeg открывают аудиоконтексты при анализе контейнера.
// Выход остаётся строго video-only; аудио исключается из обработки.
const PROBE_DECODERS = `${DECODERS},aac,opus,vorbis`;

const MAX_SOURCE_WIDTH = 4096;
const MAX_SOURCE_HEIGHT = 2304;
const MAX_SOURCE_PIXELS = MAX_SOURCE_WIDTH * MAX_SOURCE_HEIGHT;

// Допустимый кадр проходит без обрезки.
// Недопустимый размер приводит к отказу до масштабирования.
export const PREVIEW_FRAME_FILTER =
  `crop=w='if(between(iw,1,${MAX_SOURCE_WIDTH})*between(ih,1,${MAX_SOURCE_HEIGHT}),iw,0)':h=ih:exact=1,` +
  "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease,setsar=1,format=rgb24,setparams=color_primaries=2:color_trc=2:colorspace=2";

// Только два фиксированных executable. stderr не сохраняется и не публикуется.
async function command(executable: "/usr/bin/ffprobe" | "/usr/bin/ffmpeg", args: string[],
  limit: number, signal: AbortSignal, directory: string): Promise<Buffer> {
  if (signal.aborted) throw new Error("Preview unavailable");
  return new Promise((resolve, reject) => {
    const child = spawn("/app/native/preview-decoder", [directory, executable, ...args], {
      cwd: "/tmp", env: { PATH: "/usr/bin:/bin", LANG: "C", HOME: "/tmp" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let size = 0;
    let failed = false;
    const chunks: Buffer[] = [];
    const stop = () => {
      failed = true;
      // FFmpeg не использует shell. Отдельная process group покрывает также его потомков.
      if (child.pid) { try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); } }
    };
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) stop();
      else if (!failed) chunks.push(chunk);
    });
    // При -v error даже успешный exit code FFprobe не является
    // достаточным, если декодер сообщил об ошибке.
    child.stderr.on("data", () => stop());
    child.on("error", () => { failed = true; });
    // Слот не освобождается до закрытия процесса и всех его pipe.
    child.on("close", code => {
      signal.removeEventListener("abort", stop);
      if (failed || code !== 0 || signal.aborted) reject(new Error("Preview unavailable"));
      else resolve(Buffer.concat(chunks));
    });
  });
}

async function render(data: Buffer, signal: AbortSignal): Promise<Buffer> {
  const demuxer = previewDemuxer(data);
  const directory = await mkdtemp("/tmp/hc-preview-");
  try {
    await chmod(directory, 0o700);
    const input = `${directory}/input`;
    await writeFile(input, data, { mode: 0o600, flag: "wx" });
    const inputOptions = [
      "-protocol_whitelist", "file", "-format_whitelist", demuxer,
      "-codec_whitelist", PROBE_DECODERS, "-probesize", "5242880", "-analyzeduration", "1000000",
      "-max_alloc", "33554432",
      "-max_pixels", String(MAX_SOURCE_PIXELS),
      "-threads", "1", "-f", demuxer,
    ];
    const metadata = JSON.parse((await command("/usr/bin/ffprobe", [
      "-v", "error", ...inputOptions,
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height,codec_name", "-of", "json", input,
    ], 16 * 1024, signal, directory)).toString("utf8")) as {
      streams?: Array<{ width?: number; height?: number }>;
    };
    const stream = metadata.streams?.[0];
    const width = stream?.width ?? 0;
    const height = stream?.height ?? 0;
    if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > MAX_SOURCE_WIDTH || height > MAX_SOURCE_HEIGHT) {
      throw new Error("Preview unavailable");
    }
    const output = await command("/usr/bin/ffmpeg", [
      "-nostdin", "-hide_banner", "-v", "error", "-xerror", ...inputOptions,
      "-reinit_filter", "1", "-drop_changed", "0",
      "-noautorotate", "-an", "-discard:a", "all", "-i", input, "-map", "0:v:0", "-an", "-sn", "-dn",
      "-frames:v", "1", "-filter_threads", "1", "-filter_complex_threads", "1",
      "-vf", PREVIEW_FRAME_FILTER,
      "-threads", "1", "-c:v", "png", "-pix_fmt", "rgb24", "-f", "image2pipe", "pipe:1",
    ], OUTPUT_LIMIT, signal, directory);
    return removePreviewExif(output);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

type Job = { socket: Socket; prefix: Buffer; controller: AbortController; timer: ReturnType<typeof setTimeout>; running: boolean };

export async function startPreviewWorker(): Promise<{ close(): Promise<void> }> {
  await assertPreviewSandbox();
  process.umask(0o077);
  try {
    const old = await lstat(PREVIEW_SOCKET);
    if (!old.isSocket() || old.uid !== process.getuid?.()) throw new Error("Unsafe IPC socket");
    await unlink(PREVIEW_SOCKET);
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
  }
  let active = 0;
  let officeActive = false;
  let closing = false;
  const pending: Job[] = [];
  const jobs = new Set<Job>();
  const connections = new Set<Socket>();
  const running = new Set<Promise<void>>();
  const schedule = () => {
    while (!closing && !officeActive && active < 2 && pending.length) {
      const office = officeKindFromMagic(pending[0].prefix);
      if (office && active !== 0) break;
      const job = pending.shift()!;
      if (job.controller.signal.aborted) continue;
      job.running = true;
      if (office) officeActive = true;
      active++;
      const work = serve(job).finally(() => {
        clearTimeout(job.timer);
        jobs.delete(job);
        active--;
        if (office) officeActive = false;
        running.delete(work);
        schedule();
      });
      running.add(work);
    }
  };
  const serve = async (job: Job): Promise<void> => {
    const { socket, controller } = job;
    try {
      const data = await receive(socket, controller.signal, job.prefix);
      const office = officeKindFromMagic(job.prefix);
      const output = office ? await renderOffice(data, office, controller.signal) : await render(data, controller.signal);
      if (!controller.signal.aborted && !socket.destroyed) {
        // Медленный получатель удерживает слот и полный deadline до закрытия IPC.
        await new Promise<void>(resolve => {
          socket.once("close", resolve);
          socket.end(Buffer.concat([office ? officeHeader("HOR1", output.length) : previewHeader("HCR1", output.length), output]));
        });
      }
    } catch { socket.destroy(); }
  };
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => {});
    socket.pause();

    // Общий предел включает ещё не классифицированные соединения.
    // Два дополнительных места позволяют проверить listener
    // при заполненной очереди из десяти media jobs.
    if (closing || connections.size >= 12) {
      socket.destroy();
      return;
    }

    connections.add(socket);
    const controller = new AbortController();
    const expire = () => { controller.abort(); socket.destroy(); };
    let timer = setTimeout(expire, DEADLINE_MS);

    socket.once("close", () => {
      connections.delete(socket);
      clearTimeout(timer);
      controller.abort();
    });

    const incomplete = () => socket.destroy();

    const classify = () => {
      // Читается только magic; оставшиеся байты остаются в socket.
      const prefix = socket.read(4) as Buffer | null;
      if (!prefix) return;

      socket.off("readable", classify);
      socket.off("end", incomplete);

      if (closing || controller.signal.aborted) {
        socket.destroy();
        return;
      }

      if (exactBytes(prefix, 0, "HCH1")) {
        const healthTimer = setTimeout(
          () => socket.destroy(), HEALTH_DEADLINE_MS,
        );
        socket.once("close", () => clearTimeout(healthTimer));

        // Нулевой payload и EOF обязательны.
        // Служебный запрос не занимает decoder slot.
        void receive(socket, controller.signal, prefix).then(
          () => {
            if (!closing && !controller.signal.aborted && !socket.destroyed) {
              socket.end(previewHeader("HCA1", 0));
            } else {
              socket.destroy();
            }
          },
          () => socket.destroy(),
        );
        return;
      }

      const office = officeKindFromMagic(prefix);
      if ((!exactBytes(prefix, 0, "HCP1") && !office) || jobs.size >= 10 ||
          (office && [...jobs].some(job => officeKindFromMagic(job.prefix)))) {
        socket.destroy();
        return;
      }

      if (office) { clearTimeout(timer); timer = setTimeout(expire, OFFICE_DEADLINE_MS); }
      const job: Job = {
        socket, prefix, controller, timer, running: false,
      };
      jobs.add(job);

      socket.on("close", () => {
        if (!job.running) {
          const index = pending.indexOf(job);
          if (index >= 0) pending.splice(index, 1);
          jobs.delete(job);
        }
      });

      pending.push(job);
      schedule();
    };

    socket.once("end", incomplete);
    socket.on("readable", classify);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PREVIEW_SOCKET, () => { server.off("error", reject); resolve(); });
  });
  await chmod(PREVIEW_SOCKET, 0o600);
  return {
    async close() {
      closing = true;
      for (const job of jobs) { job.controller.abort(); job.socket.destroy(); }
      for (const socket of connections) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await Promise.all(running);
      // net.Server удаляет собственный Unix socket при закрытии listener.
    },
  };
}

function receive(socket: Socket, signal: AbortSignal, prefix: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let header = prefix;
    const health = exactBytes(prefix, 0, "HCH1");
    let data: Buffer | undefined;
    let offset = 0;
    const cleanup = () => {
      socket.off("data", onData); socket.off("end", onEnd); socket.off("close", fail);
      signal.removeEventListener("abort", fail);
    };
    const fail = () => { cleanup(); reject(new Error("Preview unavailable")); };
    const onData = (chunk: Buffer) => {
      if (header.length < 8) {
        const needed = 8 - header.length;
        header = Buffer.concat([header, chunk.subarray(0, needed)]);
        chunk = chunk.subarray(needed);
        if (header.length < 8) return;
        const length = header.readUInt32BE(4);
        if (health) {
          if (!exactBytes(header, 0, "HCH1") || length !== 0) return fail();
        } else {
          const office = officeKindFromMagic(prefix);
          if ((!exactBytes(header, 0, "HCP1") && !office) || length < 1 || length > (office ? OFFICE_INPUT_LIMIT : INPUT_LIMIT)) return fail();
        }
        data = Buffer.alloc(length);
      }
      if (!data || offset + chunk.length > data.length) return fail();
      chunk.copy(data, offset);
      offset += chunk.length;
    };
    const onEnd = () => {
      if (!data || offset !== data.length) return fail();
      cleanup(); resolve(data);
    };
    socket.on("data", onData); socket.on("end", onEnd); socket.on("close", fail);
    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted || socket.destroyed || socket.readableEnded) fail();
    else socket.resume();
  });
}

if (require.main === module) {
  void startPreviewWorker().then(worker => {
    const stop = () => { void worker.close().then(() => process.exit(0), () => process.exit(1)); };
    process.once("SIGTERM", stop); process.once("SIGINT", stop);
  }).catch(() => { console.error("Preview worker unavailable"); process.exit(1); });
}
