import { CloudWatchLogsClient, CreateLogStreamCommand, FilterLogEventsCommand, PutLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { aggregate, type DayStats } from "./log-stats";

// The daily Stats function (aws/template.yaml `Stats`, #1332). It reads one UTC day of the three log groups, counts them with
// aggregate() (src/log-stats.ts) and writes that one line to the stats group, stream <day>. Nothing else is written, and a failure
// writes nothing (a day with no line is what the reader reports as 「集計なし」).
export type LogsSender = { send(command: any): Promise<any> };
export type StatsLogs = {
  // cdn is the us-east-1 client (the CloudFront access logs live there); here reads the Web and Host groups and writes the stats group.
  cdn: LogsSender; here: LogsSender;
  groups: { cdn: string; web: string; host: string; stats: string };
};

const DAY_MS = 86_400_000;
const isDay = (day: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(at) && new Date(at).toISOString().startsWith(day); // 2026-02-30 is refused, not rolled over
};
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

// The day to count: the payload's `day` (YYYY-MM-DD, not after today in UTC), or yesterday in UTC when the payload names none.
export function statsDay(payload: { day?: unknown } | undefined, now: Date): string {
  const today = utcDay(now.getTime());
  if (payload?.day === undefined) return utcDay(Date.parse(today + "T00:00:00Z") - DAY_MS);
  const day = payload.day;
  if (typeof day !== "string" || !isDay(day) || day > today) throw new Error("day は今日（UTC）以前の YYYY-MM-DD で指定してください");
  return day;
}

// Every message of one group in the window, all pages (FilterLogEvents answers a page and a nextToken while more remain).
async function readGroup(sender: LogsSender, logGroupName: string, startTime: number, endTime: number): Promise<string[]> {
  const messages: string[] = [];
  let nextToken: string | undefined;
  do {
    const page = await sender.send(new FilterLogEventsCommand({ logGroupName, startTime, endTime, nextToken }));
    for (const event of page.events ?? []) if (typeof event.message === "string") messages.push(event.message);
    nextToken = page.nextToken;
  } while (nextToken);
  return messages;
}

// Counts the day and writes its one line. The day is checked before anything is read or written.
export async function runStats(day: string, logs: StatsLogs): Promise<DayStats> {
  if (!isDay(day)) throw new Error("day は YYYY-MM-DD で指定してください");
  // FilterLogEvents counts an event at endTime in, so the window stops one millisecond before the next day.
  const startTime = Date.parse(day + "T00:00:00Z"), endTime = startTime + DAY_MS - 1;
  const messages = [
    ...await readGroup(logs.cdn, logs.groups.cdn, startTime, endTime),
    ...await readGroup(logs.here, logs.groups.web, startTime, endTime),
    ...await readGroup(logs.here, logs.groups.host, startTime, endTime),
  ];
  const stats = aggregate(day, messages);
  try {
    await logs.here.send(new CreateLogStreamCommand({ logGroupName: logs.groups.stats, logStreamName: day }));
  } catch (error) {
    if ((error as { name?: string }).name !== "ResourceAlreadyExistsException") throw error;
  }
  await logs.here.send(new PutLogEventsCommand({ logGroupName: logs.groups.stats, logStreamName: day, logEvents: [{ timestamp: Date.now(), message: JSON.stringify(stats) }] }));
  return stats;
}

let clients: StatsLogs | undefined;
// The clients are made on the first call (a Lambda container keeps them); the environment names the groups (aws/template.yaml).
function fromEnv(): StatsLogs {
  return clients ??= {
    cdn: new CloudWatchLogsClient({ region: "us-east-1" }),
    here: new CloudWatchLogsClient({}),
    groups: { cdn: process.env.CAPSULE_STATS_CDN_GROUP!, web: process.env.CAPSULE_STATS_WEB_GROUP!, host: process.env.CAPSULE_STATS_HOST_GROUP!, stats: process.env.CAPSULE_STATS_GROUP! },
  };
}

// The schedule (01:00 UTC) gives no payload; an operator may invoke it with { payload: { day } } to count a day again.
export async function handler(event: { payload?: { day?: unknown } } | undefined) {
  try {
    const day = statsDay(event?.payload, new Date());
    await runStats(day, fromEnv());
    return { ok: true, day };
  } catch (error) {
    // The kind and the error's name only: a message can carry a log line's text.
    console.log(JSON.stringify({ kind: "error", name: error instanceof Error ? error.name : "unknown" }));
    throw error;
  }
}
