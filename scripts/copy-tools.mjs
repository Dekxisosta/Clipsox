// Puts the tools Clipsox ships with into src-tauri/bin, taken from your PATH.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const bin = path.join(import.meta.dirname, "..", "src-tauri", "bin");
fs.mkdirSync(bin, { recursive: true });

for (const name of ["yt-dlp.exe", "ffmpeg.exe", "ffprobe.exe", "deno.exe"]) {
  const target = path.join(bin, name);
  if (fs.existsSync(target)) continue;
  let source;
  try {
    source = execFileSync("where.exe", [name], { encoding: "utf8" }).split(/\r?\n/)[0];
  } catch {
    console.error(`${name} isn't on your PATH. Run: winget install yt-dlp.yt-dlp`);
    process.exit(1);
  }
  source = fs.realpathSync(source);
  try {
    fs.linkSync(source, target); // no extra disk space when on the same drive
  } catch {
    fs.copyFileSync(source, target);
  }
  console.log(`${name} <- ${source}`);
}
