// 校正は1つの Copilot 画面で順番に送る。作った画面は、作った側が必ず閉じる。
//
//   node tools/Test-WorkerPageCleanup.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const app = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = name => readFileSync(join(app, name), "utf8").replace(/^\s*#.*$/gm, "");
const job = read("src/ReviewJob.ps1"), client = read("src/CopilotClient.ps1"), measure = read("tools/Measure-Concurrency.ps1");

let bad = 0;
const t = (name, cond) => { if (cond) console.log("  ok   " + name); else { bad++; console.error("  FAIL " + name); } };

t("ReviewJob は並列用の画面を作らない", !/New-KoseiCopilotWorkerPages|ConcurrentQueue|RunspacePool/.test(job));
t("接続は PoolSize 1 で開く", /Connect-CopilotBridge [^\r\n]*-PoolSize 1\b/.test(client) && !/-PoolSize (?!1\b)/.test(client));
t("画面を使い回し、無いときに1つだけ用意する", /if \(!\$script:KoseiBridgeState\.Page\) \{ \$script:KoseiBridgeState\.Page=New-KoseiCopilotWorkerPages -Settings \$Settings -Count 1 \}/.test(client));
t("計測用の道具は、作った画面を閉じる", /New-KoseiCopilotWorkerPages/.test(measure) && /Close-KoseiCopilotWorkerPages/.test(measure));

if (bad) { console.error(`\nTest-WorkerPageCleanup: FAIL (${bad})`); process.exit(1); }
console.log("\nTest-WorkerPageCleanup: PASS");
