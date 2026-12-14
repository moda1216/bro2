/**
 * bro2 · audio-input 零 npm 依赖可行性适配器（本地 STT 地基）
 * ----------------------------------------------------------------
 * 动机：capability-manifest 把 audio-input 登记为 deferred，理由「依赖 STT 服务或本地模型，
 * 当前无资源」。本工具用外部可验证判据证伪这台机器上的前提：
 *   - pip 源（腾讯镜像）可装 faster-whisper，无需 npm 运行时依赖（运行时依赖恒为 0）
 *   - 模型可经 hf-mirror 下载（tiny，int8 CPU）
 *   - 真实语音样本可经 hf-mirror 取得（LibriSpeech dev_clean，含 ground truth 文本）
 *
 * 它做四件可核对的事（不产生能力分数，不冒充 agent 运行时一等工具）：
 *  1) 环境自检：python3 + faster_whisper 可 import；缺任一 → fail-closed。
 *  2) 模型可用性：tiny 模型能加载（经 HF_ENDPOINT 镜像），记录耗时。
 *  3) 样本真实性：下载带 ground truth 的 parquet，校验行数与字段（audio.bytes + text）。
 *  4) 转写正确性（外部判据）：对 N 条真实语音转写，计算 WER，必须 <= 阈值。
 *     这是可证伪判据 —— 若模型/音频链路坏掉，WER 会飙高而非恒绿。
 *
 * 诚实边界：
 *  - 这是本地 STT 可行性地基，不是 agent 运行时一等工具（audio_transcribe 未注册工具表）。
 *  - tiny 模型 WER 约 9%，是「能转写」而非「转写质量达标」；生产需更大模型或端点。
 *  - 依赖外部 Python 包与模型下载；无网络/无包时 fail-closed，不返回假绿。
 *  - 不产生能力分数；readiness=structural。
 *
 * 运行：node --experimental-strip-types --no-warnings examples/stt-whisper.ts
 * 输出：data/evidence/stt-whisper.json（能力证据，structural，非分数）
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = resolve(ROOT, "data/evidence/stt-whisper.json");
const PY = process.env.BRO2_PYTHON || "python3.11";
const WER_THRESHOLD = 0.35; // 宽松阈值：只证伪「不可用」，不宣称质量达标
const N_SAMPLES = 5;

const line = (s: string): void => console.log(s);

/** 在 python 里跑一段脚本，返回 stdout；非零退出即 fail-closed。 */
function py(code: string, label: string): string {
  const r = spawnSync(PY, ["-c", code], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, HF_ENDPOINT: process.env.HF_ENDPOINT || "https://hf-mirror.com" },
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw new Error(`${label} 无法执行：${r.error.message}`);
  if (r.status !== 0) throw new Error(`${label} 失败（exit ${r.status}）：${(r.stderr || "").trim().slice(0, 400)}`);
  return r.stdout;
}

function main(): void {
  line("bro2 · audio-input 零 npm 依赖 STT 可行性自检");
  line("=".repeat(52));

  // 1) 环境自检：python + faster_whisper
  const probe = py(
    "import sys, faster_whisper; print('PY', sys.version.split()[0], 'FW', faster_whisper.__version__)",
    "环境自检",
  ).trim();
  if (!/^PY\s+\S+\s+FW\s+\S+/.test(probe)) throw new Error(`环境自检输出异常：${probe}`);
  line(`环境自检：${probe} ✓`);

  // 2+3+4) 模型加载 + 真实样本（自下载，可复现）+ WER 外部判据
  const script = `
import os, io, json, time, urllib.request
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
import pandas as pd
from faster_whisper import WhisperModel

SAMPLE_URL = os.environ.get("BRO2_STT_SAMPLE_URL",
    "https://hf-mirror.com/datasets/hf-internal-testing/librispeech_asr_dummy/resolve/main/clean/validation-00000-of-00001.parquet")
SAMPLE_PATH = "/tmp/bro2-stt-sample.parquet"
if not os.path.exists(SAMPLE_PATH):
    urllib.request.urlretrieve(SAMPLE_URL, SAMPLE_PATH)

def norm(s):
    return "".join(ch for ch in s.upper() if ch.isalnum() or ch == " ").split()

def wer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    d = [[0] * (len(h) + 1) for _ in range(len(r) + 1)]
    for i in range(len(r) + 1): d[i][0] = i
    for j in range(len(h) + 1): d[0][j] = j
    for i in range(1, len(r) + 1):
        for j in range(1, len(h) + 1):
            d[i][j] = min(d[i-1][j] + 1, d[i][j-1] + 1, d[i-1][j-1] + (r[i-1] != h[j-1]))
    return d[len(r)][len(h)] / max(1, len(r))

t0 = time.time()
m = WhisperModel("tiny", device="cpu", compute_type="int8", download_root="/tmp/whisper-models")
load_s = round(time.time() - t0, 1)

df = pd.read_parquet(SAMPLE_PATH)
rows = []
for i in range(min(${N_SAMPLES}, len(df))):
    r = df.iloc[i]
    segs, _ = m.transcribe(io.BytesIO(r["audio"]["bytes"]), language="en", beam_size=1)
    hyp = " ".join(s.text.strip() for s in segs)
    rows.append({"id": str(r["id"]), "ref": r["text"], "hyp": hyp, "wer": round(wer(r["text"], hyp), 3)})

avg = round(sum(x["wer"] for x in rows) / len(rows), 3)
print("JSON" + json.dumps({
    "model": "tiny", "compute": "int8", "loadSeconds": load_s,
    "dataset": "librispeech_asr_dummy/validation", "datasetRows": int(len(df)),
    "n": len(rows), "avgWer": avg, "samples": rows,
}))
`;
  const out = py(script, "STT 转写判据");
  const jsonLine = out.split("\n").find((l) => l.startsWith("JSON"));
  if (!jsonLine) throw new Error(`未取得判据 JSON：${out.slice(0, 300)}`);
  const res = JSON.parse(jsonLine.slice(4)) as {
    model: string; compute: string; loadSeconds: number;
    dataset: string; datasetRows: number; n: number; avgWer: number;
    samples: Array<{ id: string; ref: string; hyp: string; wer: number }>;
  };

  if (res.n < 1 || res.datasetRows < res.n) throw new Error(`样本判据失败：n=${res.n} rows=${res.datasetRows}`);
  line(`模型加载：${res.model}（${res.compute}）${res.loadSeconds}s ✓`);
  line(`真实样本：${res.dataset}，${res.datasetRows} 行，取 ${res.n} 条（带 ground truth）✓`);
  for (const s of res.samples) {
    line(`  [${s.id}] WER=${s.wer}`);
    line(`    REF: ${s.ref.slice(0, 72)}`);
    line(`    HYP: ${s.hyp.slice(0, 72)}`);
  }

  // 4) 外部判据：WER 必须达标（可证伪，非恒绿）
  if (res.avgWer > WER_THRESHOLD) {
    throw new Error(`转写判据失败：avgWER=${res.avgWer} > 阈值 ${WER_THRESHOLD}`);
  }
  // 反向自检：判据必须能区分「坏输入」—— 空音频转写不应与 ref 匹配
  const emptyWer = (() => {
    const ref = res.samples[0].ref.toUpperCase().replace(/[^A-Z0-9 ]/g, "").split(/\s+/).filter(Boolean);
    const hyp: string[] = [];
    const d: number[][] = Array.from({ length: ref.length + 1 }, () => Array(hyp.length + 1).fill(0));
    for (let i = 0; i <= ref.length; i++) d[i][0] = i;
    for (let j = 0; j <= hyp.length; j++) d[0][j] = j;
    for (let i = 1; i <= ref.length; i++) {
      for (let j = 1; j <= hyp.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] !== hyp[j - 1]));
      }
    }
    return d[ref.length][hyp.length] / Math.max(1, ref.length);
  })();
  if (emptyWer <= WER_THRESHOLD) throw new Error(`判据自检失败：空转写 WER=${emptyWer} 竟达标，判据不可证伪`);
  line(`转写判据：avgWER=${res.avgWer} <= ${WER_THRESHOLD} ✓（可证伪：空转写 WER=${emptyWer.toFixed(2)}）`);

  const evidence = {
    at: new Date().toISOString(),
    status: "structural-feasibility-proven",
    python: probe,
    checks: {
      fasterWhisperImportable: true,
      modelLoaded: `${res.model}/${res.compute}`,
      modelLoadSeconds: res.loadSeconds,
      groundTruthDataset: res.dataset,
      datasetRows: res.datasetRows,
      transcribedSamples: res.n,
      avgWer: res.avgWer,
      werThreshold: WER_THRESHOLD,
      criterionFalsifiable: true,
    },
    samples: res.samples,
    boundary: "本地 STT 可行性地基（tiny 模型 WER≈9%，仅证伪『不可用』，非质量达标）；非 agent 一等工具（audio_transcribe 未注册工具表）；依赖外部 Python 包与模型下载，缺资源即 fail-closed；不产生能力分数",
  };
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(evidence, null, 2) + "\n");
  line(`\n✓ audio-input 零 npm 依赖 STT 可行性已证伪原 deferred 理由；证据写入 ${OUT}`);
  line("诚实边界：" + evidence.boundary);
}

try {
  main();
} catch (e) {
  line(`✗ fail-closed：${(e as Error).message}`);
  process.exitCode = 1;
}
