import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeRemoteMediaUrl } from './r2Client';

const execFileAsync = promisify(execFile);

const DOWNLOAD_TIMEOUT_MS = 45_000;
const FFMPEG_TIMEOUT_MS = 45_000;
const MAX_VIDEO_DOWNLOAD_BYTES = 180 * 1024 * 1024; // 180 MB
const MAX_IMAGE_DOWNLOAD_BYTES = 15 * 1024 * 1024; // 15 MB

export interface ExtractedVideoFrame {
  filePath: string;
  timestampSeconds: number | null;
  source: 'ffmpeg-frame' | 'thumbnail';
}

export interface VideoExtractionResult {
  workDir: string;
  durationSeconds: number | null;
  frames: ExtractedVideoFrame[];
  ffmpegAvailable: boolean;
  warnings: string[];
  cleanup: () => Promise<void>;
}

let cachedFfmpegBinary: string | null | undefined;
let cachedFfprobeBinary: string | null | undefined;

export async function checkFfmpegBinaries(): Promise<{
  ffmpeg: string | null;
  ffprobe: string | null;
}> {
  if (cachedFfmpegBinary === undefined) {
    try {
      await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
      cachedFfmpegBinary = 'ffmpeg';
    } catch {
      cachedFfmpegBinary = null;
    }
  }
  if (cachedFfprobeBinary === undefined) {
    try {
      await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
      cachedFfprobeBinary = 'ffprobe';
    } catch {
      cachedFfprobeBinary = null;
    }
  }
  return { ffmpeg: cachedFfmpegBinary, ffprobe: cachedFfprobeBinary };
}

function assertInsideWorkDir(workDir: string, candidatePath: string): string {
  const base = path.resolve(workDir);
  const resolved = path.resolve(candidatePath);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('Invalid extracted frame file path outside isolated workspace.');
  }
  return resolved;
}

async function downloadMediaToFile(
  rawUrl: string,
  destPath: string,
  maxBytes: number,
  label: string
): Promise<number> {
  const safeUrl = await assertSafeRemoteMediaUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);

  let res: globalThis.Response;
  try {
    res = await fetch(safeUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new Error(`Failed to download ${label} (${res.status} ${res.statusText}).`);
  }

  if (res.url && res.url !== safeUrl.toString()) {
    await assertSafeRemoteMediaUrl(res.url);
  }

  const contentLength = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${label} exceeds ${Math.round(maxBytes / (1024 * 1024))} MB local scan cap.`);
  }

  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.byteLength === 0) {
    throw new Error(`Downloaded ${label} is empty.`);
  }
  if (buf.byteLength > maxBytes) {
    throw new Error(`${label} exceeds ${Math.round(maxBytes / (1024 * 1024))} MB local scan cap.`);
  }

  await fs.writeFile(destPath, buf);
  return buf.byteLength;
}

async function probeVideoDurationSeconds(
  ffprobeBin: string,
  videoFilePath: string
): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        videoFilePath,
      ],
      { timeout: 15_000 }
    );
    const val = Number(String(stdout ?? '').trim());
    return Number.isFinite(val) && val > 0 ? val : null;
  } catch {
    return null;
  }
}

export async function extractFramesFromRemoteVideo(options: {
  videoUrl?: string;
  thumbnailUrl?: string;
  frameCount?: number;
}): Promise<VideoExtractionResult> {
  const workDir = path.join(os.tmpdir(), `blade-mod-${crypto.randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });

  const cleanup = async () => {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  };

  const warnings: string[] = [];
  const frames: ExtractedVideoFrame[] = [];
  const targetFrameCount = Math.max(2, Math.min(16, Math.round(options.frameCount ?? 8)));
  const bins = await checkFfmpegBinaries();
  const ffmpegAvailable = Boolean(bins.ffmpeg);

  let durationSeconds: number | null = null;

  try {
    if (options.thumbnailUrl) {
      try {
        const thumbPath = assertInsideWorkDir(workDir, path.join(workDir, 'thumbnail.jpg'));
        await downloadMediaToFile(options.thumbnailUrl, thumbPath, MAX_IMAGE_DOWNLOAD_BYTES, 'thumbnail');
        frames.push({
          filePath: thumbPath,
          timestampSeconds: null,
          source: 'thumbnail',
        });
      } catch (err) {
        warnings.push(err instanceof Error ? err.message : 'Thumbnail download skipped.');
      }
    }

    if (options.videoUrl) {
      if (!bins.ffmpeg) {
        warnings.push('FFmpeg binary is not installed; skipping multi-frame video extraction.');
      } else {
        try {
          const cleanPath = options.videoUrl.split('?')[0].toLowerCase();
          const ext = cleanPath.endsWith('.webm')
            ? '.webm'
            : cleanPath.endsWith('.mov')
            ? '.mov'
            : cleanPath.endsWith('.mkv')
            ? '.mkv'
            : '.mp4';
          const localVideoPath = assertInsideWorkDir(workDir, path.join(workDir, `source${ext}`));
          await downloadMediaToFile(
            options.videoUrl,
            localVideoPath,
            MAX_VIDEO_DOWNLOAD_BYTES,
            'video'
          );

          if (bins.ffprobe) {
            durationSeconds = await probeVideoDurationSeconds(bins.ffprobe, localVideoPath);
          }

          if (durationSeconds && durationSeconds > 0.5) {
            const count = durationSeconds < 4 ? Math.min(4, targetFrameCount) : targetFrameCount;
            const step = durationSeconds / (count + 1);
            for (let i = 1; i <= count; i += 1) {
              const ts = Number(Math.max(0.1, step * i).toFixed(2));
              const outFile = assertInsideWorkDir(
                workDir,
                path.join(workDir, `frame_${String(i).padStart(2, '0')}.jpg`)
              );
              try {
                await execFileAsync(
                  bins.ffmpeg,
                  [
                    '-y',
                    '-ss',
                    String(ts),
                    '-i',
                    localVideoPath,
                    '-frames:v',
                    '1',
                    '-q:v',
                    '3',
                    '-vf',
                    'scale=min(640\\,iw):-2',
                    outFile,
                  ],
                  { timeout: FFMPEG_TIMEOUT_MS }
                );
                const st = await fs.stat(outFile).catch(() => null);
                if (st && st.size > 0) {
                  frames.push({
                    filePath: outFile,
                    timestampSeconds: ts,
                    source: 'ffmpeg-frame',
                  });
                }
              } catch {
                // Continue extracting remaining timestamps
              }
            }
          }

          // Fallback uniform fps extraction if duration probe failed or produced 0 frames
          const extractedVideoFrames = frames.filter((f) => f.source === 'ffmpeg-frame').length;
          if (extractedVideoFrames === 0) {
            const pattern = assertInsideWorkDir(workDir, path.join(workDir, 'seq_%02d.jpg'));
            await execFileAsync(
              bins.ffmpeg,
              [
                '-y',
                '-i',
                localVideoPath,
                '-vf',
                'fps=1,scale=min(640\\,iw):-2',
                '-frames:v',
                String(targetFrameCount),
                '-q:v',
                '3',
                pattern,
              ],
              { timeout: FFMPEG_TIMEOUT_MS }
            );
            const dirEntries = await fs.readdir(workDir);
            for (const entry of dirEntries.sort()) {
              if (entry.startsWith('seq_') && entry.endsWith('.jpg')) {
                const full = assertInsideWorkDir(workDir, path.join(workDir, entry));
                frames.push({
                  filePath: full,
                  timestampSeconds: null,
                  source: 'ffmpeg-frame',
                });
              }
            }
          }
        } catch (err) {
          warnings.push(err instanceof Error ? err.message : 'FFmpeg video extraction error.');
        }
      }
    }

    return {
      workDir,
      durationSeconds,
      frames,
      ffmpegAvailable,
      warnings,
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
