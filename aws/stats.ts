import { daysToPrint, latestPerDay, report } from "../src/stats-report";
import { assertNoSecrets } from "../src/aws-remnants";

// Prints the daily stats of one stack (the Stats function's lines in /capsule-host/<stack>/stats, #1332), one block per UTC day,
// ending yesterday (the day's line is written the day after), and today too when its line is already there (#1334: verify counts today). Read only (filter-log-events): nothing is changed. The profile must
// be able to read the group: aws/stats-reader.yaml makes the role that can and nothing else.
// Exit 0 = printed, 1 = wrong arguments, 2 = could not read (the reason is not printed, see the message).
const args = process.argv.slice(2);
const flag = args.indexOf("--days");
const days = flag < 0 ? 7 : Number(args[flag + 1]);
const [stack, profile, region = "ap-northeast-1"] = flag < 0 ? args : args.filter((_, i) => i !== flag && i !== flag + 1);
if (!stack || !profile || !Number.isInteger(days) || days < 1) {
  console.error("Usage: bun aws/stats.ts <stack> <profile> [region] [--days N]");
  process.exit(1);
}

const DAY_MS = 86_400_000;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const todayDay = utcDay(Date.now());
const today = Date.parse(`${todayDay}T00:00:00Z`);
// The last `days` days, oldest first, ending yesterday (UTC).
const list = Array.from({ length: days }, (_, i) => utcDay(today - (days - i) * DAY_MS));

// As aws/config-check.ts's cli. Its stderr is not read: it can name ARNs (the account id), and a failure says only the fixed message.
async function cli(...rest: string[]) {
  const proc = Bun.spawn(["aws", ...rest, "--profile", profile!, "--region", region, "--no-cli-pager", "--output", "json"], { stdout: "pipe", stderr: "pipe" });
  const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error("aws logs filter-log-events に失敗しました");
  return JSON.parse(out);
}

async function messages() {
  const out: string[] = [];
  let token: string | undefined;
  do {
    const page = await cli("logs", "filter-log-events", "--log-group-name", `/capsule-host/${stack}/stats`, "--start-time", String(today - days * DAY_MS), ...(token ? ["--next-token", token] : [])) as { events?: Array<{ message?: string }>; nextToken?: string };
    for (const event of page.events ?? []) if (typeof event.message === "string") out.push(event.message);
    token = page.nextToken;
  } while (token);
  return out;
}

let lines: string[];
try {
  const stats = latestPerDay(await messages());
  lines = report(stats, daysToPrint(stats, list, todayDay));
  assertNoSecrets(lines);
} catch {
  console.error("集計を読めませんでした。プロファイルの権限を確認してください");
  process.exit(2);
}
for (const line of lines) console.log(line);
