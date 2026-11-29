import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Voice on this machine: read-aloud with the operating system's own speech (say on macOS,
 * System.Speech on Windows, spd-say or espeak-ng on Linux) and speech-to-text with Whisper run
 * locally (a whisper.cpp binary and model file, or a local Whisper server). Windows can also use
 * its built-in offline recogniser. No audio leaves the machine.
 */
export interface VoiceSettings {
  /** A local Whisper server: OpenAI-style /v1/audio/transcriptions or whisper.cpp's /inference. */
  transcribeUrl?: string;
  transcribeModel?: string;
  /** whisper.cpp model file (ggml-*.bin). Default: the first one in <data>/models. */
  whisperModel?: string;
  /** Language code for transcription, e.g. "en"; default auto. */
  language?: string;
  /** Read-aloud voice name (as the OS lists it) and speed (0.5–2, default 1). */
  voice?: string;
  rate?: number;
}

const has = (cmd: string) => {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8", timeout: 3000 });
  return r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() : undefined;
};
const cached = new Map<string, string | undefined>();
const which = (cmd: string) => (cached.has(cmd) ? cached.get(cmd) : (cached.set(cmd, has(cmd)), cached.get(cmd)));

/** The read-aloud engine on this machine, if any. */
export function speechEngine(): { kind: string; file: string } | undefined {
  if (process.platform === "darwin") return fs.existsSync("/usr/bin/say") ? { kind: "macOS speech", file: "/usr/bin/say" } : undefined;
  if (process.platform === "win32") return { kind: "Windows speech", file: "powershell.exe" };
  for (const [cmd, kind] of [
    ["spd-say", "Speech Dispatcher"],
    ["espeak-ng", "eSpeak NG"],
    ["espeak", "eSpeak"],
  ] as const) {
    const f = which(cmd);
    if (f) return { kind, file: f };
  }
}

/** Markdown as it should sound: no code, symbols or link targets. */
export function speakable(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, " (code shown on screen) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, "")
    .replace(/\|/g, ", ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

let current: ChildProcess | undefined;

export function stopSpeaking() {
  if (current && current.exitCode === null) current.kill();
  current = undefined;
  // spd-say hands speech to a daemon; tell it to stop too.
  if (process.platform === "linux" && which("spd-say")) spawn("spd-say", ["-C"], { stdio: "ignore" }).on("error", () => {});
}

/** Speak text with the OS voice. Resolves when it finishes or is stopped. */
export function speak(text: string, s: VoiceSettings = {}): Promise<void> {
  stopSpeaking();
  const eng = speechEngine();
  if (!eng) throw new Error("No speech engine on this computer. On Linux install speech-dispatcher or espeak-ng.");
  const say = speakable(text).slice(0, 20_000);
  if (!say) return Promise.resolve();
  const rate = Math.min(2, Math.max(0.5, s.rate ?? 1));
  let args: string[];
  if (process.platform === "darwin") args = [...(s.voice ? ["-v", s.voice] : []), "-r", String(Math.round(185 * rate))];
  else if (process.platform === "win32")
    args = [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${s.voice ? `try { $s.SelectVoice(${JSON.stringify(s.voice)}) } catch {}; ` : ""}$s.Rate = ${Math.round((rate - 1) * 10)}; $s.Speak([Console]::In.ReadToEnd())`,
    ];
  else if (eng.kind === "Speech Dispatcher") args = ["-w", "-e", "-r", String(Math.round((rate - 1) * 100)), ...(s.voice ? ["-y", s.voice] : [])];
  else args = ["--stdin", "-s", String(Math.round(170 * rate)), ...(s.voice ? ["-v", s.voice] : [])];
  return new Promise((resolve, reject) => {
    const p = spawn(eng.file, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
    current = p;
    let err = "";
    p.stderr?.on("data", (d) => (err += d));
    p.on("error", (e) => reject(e));
    p.on("close", (code, sig) => (code === 0 || sig ? resolve() : reject(new Error(err.trim() || `${eng.kind} exited with ${code}`))));
    p.stdin?.end(say);
  });
}

export const modelsDir = (dataDir: string) => path.join(dataDir, "models");

/** whisper.cpp's command-line program, under its current and older names. */
export const whisperBinary = () => which("whisper-cli") ?? which("whisper-cpp") ?? which("whisper.cpp");

/** The Whisper model file to use: the setting, or the newest ggml-*.bin in the models folder or Homebrew's. */
export function whisperModel(dataDir: string, s: VoiceSettings = {}): string | undefined {
  if (s.whisperModel) return fs.existsSync(s.whisperModel) ? s.whisperModel : undefined;
  for (const dir of [modelsDir(dataDir), "/opt/homebrew/share/whisper-cpp", "/usr/local/share/whisper-cpp", path.join(os.homedir(), ".cache", "whisper")]) {
    try {
      const f = fs.readdirSync(dir).filter((x) => /^ggml-.*\.bin$/.test(x)).sort((a, b) => (/base|small/.test(b) ? 1 : 0) - (/base|small/.test(a) ? 1 : 0))[0];
      if (f) return path.join(dir, f);
    } catch {
      /* not there */
    }
  }
}

export type TranscriberKind = "server" | "whisper.cpp" | "windows";

export function transcriber(dataDir: string, s: VoiceSettings = {}): { kind: TranscriberKind; detail: string } | undefined {
  if (s.transcribeUrl) return { kind: "server", detail: s.transcribeUrl };
  const bin = whisperBinary();
  const model = whisperModel(dataDir, s);
  if (bin && model) return { kind: "whisper.cpp", detail: path.basename(model) };
  if (process.platform === "win32") return { kind: "windows", detail: "Windows speech recognition" };
}

export function voiceStatus(dataDir: string, s: VoiceSettings = {}) {
  const t = transcriber(dataDir, s);
  const speakEng = speechEngine();
  const bin = whisperBinary();
  const model = whisperModel(dataDir, s);
  const hint = t
    ? undefined
    : !bin
      ? process.platform === "darwin"
        ? "Install whisper.cpp for voice input: brew install whisper-cpp"
        : "Install whisper.cpp (the whisper-cli program) for voice input, or set a local Whisper server in Settings."
      : "Download a speech model for voice input.";
  return { speak: speakEng?.kind ?? null, transcribe: t ?? null, whisperBinary: bin ?? null, model: model ?? null, needsModel: !!bin && !model, hint };
}

/** 16-bit PCM WAV, mono, for Whisper and the Windows recogniser. */
export function pcmToWav(samples: Int16Array, rate = 16000): Buffer {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples.length * 2, 40);
  Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).copy(b, 44);
  return b;
}

function run(file: string, args: string[], timeoutMs: number, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(file, args, { stdio: [input ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    const t = setTimeout(() => p.kill(), timeoutMs);
    p.stdout?.on("data", (d) => (out += d));
    p.stderr?.on("data", (d) => (err += d));
    p.on("error", (e) => (clearTimeout(t), reject(e)));
    p.on("close", (code) => (clearTimeout(t), code === 0 ? resolve(out) : reject(new Error(err.trim().split("\n").slice(-3).join(" ") || `exited with ${code}`))));
    if (input) p.stdin?.end(input);
  });
}

/** Text of a WAV recording. */
export async function transcribe(wav: Buffer, dataDir: string, s: VoiceSettings = {}): Promise<string> {
  const t = transcriber(dataDir, s);
  if (!t) throw new Error(voiceStatus(dataDir, s).hint ?? "Voice input is not set up.");
  if (t.kind === "server") {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "speech.wav");
    form.append("model", s.transcribeModel ?? "whisper-1");
    form.append("response_format", "json");
    if (s.language) form.append("language", s.language);
    const r = await fetch(s.transcribeUrl!, { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw new Error(`The speech server answered ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { text?: string };
    return (j.text ?? "").trim();
  }
  const file = path.join(os.tmpdir(), `enclave-voice-${process.pid}-${Date.now()}.wav`);
  fs.writeFileSync(file, wav);
  try {
    if (t.kind === "whisper.cpp") {
      const threads = String(Math.max(1, Math.min(4, os.cpus().length - 1)));
      const out = await run(whisperBinary()!, ["-m", whisperModel(dataDir, s)!, "-f", file, "-nt", "-np", "-t", threads, "-l", s.language ?? "auto"], 180_000);
      return out.replace(/\[[^\]]*\]/g, "").replace(/\s+/g, " ").trim();
    }
    // Windows: the offline desktop recogniser, reading the file.
    const ps = `Add-Type -AssemblyName System.Speech; $r = New-Object System.Speech.Recognition.SpeechRecognitionEngine; $r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar)); $r.SetInputToWaveFile(${JSON.stringify(file)}); $out = @(); while ($true) { $x = $r.Recognize(); if (-not $x) { break }; $out += $x.Text }; $out -join ' '`;
    return (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], 120_000)).trim();
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/** Whisper models the app can fetch, smallest first. */
export const WHISPER_MODELS = {
  "base.en": { file: "ggml-base.en.bin", mb: 142, note: "English, good balance" },
  base: { file: "ggml-base.bin", mb: 142, note: "Many languages" },
  "tiny.en": { file: "ggml-tiny.en.bin", mb: 75, note: "English, fastest" },
} as const;

/** Download a Whisper model into <data>/models. Calls onProgress with 0–1. */
export async function downloadWhisperModel(dataDir: string, name: keyof typeof WHISPER_MODELS, onProgress?: (p: number) => void): Promise<string> {
  const m = WHISPER_MODELS[name];
  if (!m) throw new Error(`unknown model ${name}`);
  const dir = modelsDir(dataDir);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, m.file);
  if (fs.existsSync(dest)) return dest;
  const r = await fetch(`https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${m.file}`);
  if (!r.ok || !r.body) throw new Error(`download failed: ${r.status}`);
  const total = Number(r.headers.get("content-length")) || m.mb * 1_048_576;
  const part = dest + ".part";
  const out = fs.createWriteStream(part);
  let got = 0;
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(value)) await new Promise<void>((res) => out.once("drain", () => res()));
      onProgress?.(got / total);
    }
    await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
  } catch (e) {
    out.destroy();
    fs.rmSync(part, { force: true });
    throw e;
  }
  fs.renameSync(part, dest);
  return dest;
}
