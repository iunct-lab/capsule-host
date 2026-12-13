import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { CreateLogStreamCommand, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { handler, runStats, statsDay, type StatsLogs } from "./aws-stats";
import { aggregate } from "./log-stats";

// The outside service only (CloudWatch Logs) is a fake; runStats and aggregate are the real ones. A page is a list of messages, or an
// Error the call throws; a group's pages follow each other through nextToken (the page's index).
const DAY = "2026-12-11";
const groups = { cdn: "/capsule-host/stack/cdn", web: "/capsule-host/stack/web", host: "/aws/lambda/stack-Host", stats: "/capsule-host/stack/stats" };
const ID = "0123456789abcdef0123456789abcdef", IP = "203.0.113.9", UA = "Mozilla/5.0 (test-user-agent)";
const row = (path: string, status: number, seconds: number) =>
  JSON.stringify({ "cs-uri-stem": path, "sc-status": status, "time-taken": seconds, "c-ip": IP, "cs(User-Agent)": UA, "x-edge-request-id": ID });
const refused = JSON.stringify({ kind: "refused", method: "POST", action: "ACTION-SECRET", reason: "seat-gone", ip: IP });
const failure = JSON.stringify({ kind: "error", name: "TypeError" });

function fakeLogs(pages: Record<string, Array<string[] | Error>>) {
  const sent: Array<{ name: string; input: any }> = [], streams = new Set<string>();
  const send = async (command: any) => {
    const input = command.input;
    sent.push({ name: command.constructor.name, input });
    if (command instanceof FilterLogEventsCommand) {
      const list = pages[input.logGroupName] ?? [];
      const at = input.nextToken ? Number(input.nextToken) : 0;
      const page = list[at];
      if (page === undefined) throw new Error("no such page");
      if (page instanceof Error) throw page;
      return { events: page.map(message => ({ message })), nextToken: at + 1 < list.length ? String(at + 1) : undefined };
    }
    if (command instanceof CreateLogStreamCommand) {
      if (streams.has(input.logStreamName)) throw Object.assign(new Error("exists"), { name: "ResourceAlreadyExistsException" });
      streams.add(input.logStreamName);
    }
    return {};
  };
  return { sent, logs: { cdn: { send }, here: { send }, groups } satisfies StatsLogs };
}

test("書くのは集計だけ: the day's line is aggregate()'s output, all pages counted, and no id, address, user agent or action is written", async () => {
  const cdn1 = row(`/v1/c/${ID}`, 200, 0.1), cdn2 = row(`/v1/c/${ID}/media`, 404, 0.3), cdn3 = row("/index.html", 200, 0.05);
  const web = JSON.stringify({ kind: "error", name: "TypeError" }), host = `2026-12-11T10:00:00.000Z\treq-1\tINFO ${refused}`;
  const { sent, logs } = fakeLogs({ [groups.cdn]: [[cdn1, cdn2], [cdn3]], [groups.web]: [[web]], [groups.host]: [[host]] });
  const stats = await runStats(DAY, logs);
  expect(stats.requests).toBe(3); // the second CDN page is read too
  expect(stats.status["2xx"]).toBe(2);
  expect(stats.refused["seat-gone"]).toBe(1);
  expect(stats.errors).toBe(1);
  const put = sent.filter(s => s.name === "PutLogEventsCommand");
  expect(put).toHaveLength(1);
  expect(put[0]!.input.logStreamName).toBe(DAY);
  const message: string = put[0]!.input.logEvents[0].message;
  expect(message).toBe(JSON.stringify(aggregate(DAY, [cdn1, cdn2, cdn3, web, host])));
  for (const secret of [ID, IP, UA, "ACTION-SECRET", "req-1"]) expect(message).not.toContain(secret);
});

test("書くのは集計だけ: a read that fails writes no line and throws the error; a stream made before is not an error", async () => {
  const { sent, logs } = fakeLogs({ [groups.cdn]: [[row("/index.html", 200, 0.1)], new Error("boom")] });
  await expect(runStats(DAY, logs)).rejects.toThrow("boom");
  expect(sent.map(s => s.name)).not.toContain("PutLogEventsCommand");
  expect(sent.map(s => s.name)).not.toContain("CreateLogStreamCommand");
  // A second run of the same day finds the stream there and writes its line again (no error).
  const again = fakeLogs({ [groups.cdn]: [[]], [groups.web]: [[]], [groups.host]: [[]] });
  await runStats(DAY, again.logs);
  await runStats(DAY, again.logs);
  expect(again.sent.filter(s => s.name === "PutLogEventsCommand")).toHaveLength(2);
});

test("日: without a payload day the function counts yesterday (UTC), and a named day is read as given", async () => {
  expect(statsDay(undefined, new Date("2026-12-12T00:30:00Z"))).toBe("2026-12-11");
  expect(statsDay({}, new Date("2026-12-12T23:59:00Z"))).toBe("2026-12-11");
  // 00:30 JST on 12-13 is still 12-12 in UTC, so the day is 12-11.
  expect(statsDay(undefined, new Date("2026-12-12T15:30:00Z"))).toBe("2026-12-11");
  expect(statsDay({ day: "2026-12-10" }, new Date("2026-12-12T00:30:00Z"))).toBe("2026-12-10");
  expect(statsDay({ day: "2026-12-12" }, new Date("2026-12-12T00:30:00Z"))).toBe("2026-12-12");
  // The window is the UTC day: from 00:00Z to the next 00:00Z, on each of the three groups.
  const { sent, logs } = fakeLogs({ [groups.cdn]: [[]], [groups.web]: [[]], [groups.host]: [[]] });
  await runStats(DAY, logs);
  const reads = sent.filter(s => s.name === "FilterLogEventsCommand");
  expect(reads.map(s => s.input.logGroupName)).toEqual([groups.cdn, groups.web, groups.host]);
  for (const read of reads) {
    expect(read.input.startTime).toBe(Date.parse("2026-12-11T00:00:00Z"));
    expect(read.input.endTime).toBe(Date.parse("2026-12-12T00:00:00Z") - 1); // FilterLogEvents counts endTime in: the next day's 00:00:00.000 is not this day's
  }
});

test("日: a malformed or future day is refused before anything is read or written", async () => {
  const now = new Date("2026-12-12T00:30:00Z");
  for (const day of ["2026-12-13", "2026-02-30", "12/11", "2026-12-11T00:00:00Z"]) {
    expect(() => statsDay({ day }, now)).toThrow("YYYY-MM-DD");
  }
  const { sent, logs } = fakeLogs({});
  await expect(runStats("2026-02-30", logs)).rejects.toThrow("YYYY-MM-DD");
  expect(sent).toEqual([]);
  // The Lambda entry logs the error's name only, and rethrows.
  const lines: string[] = [], log = console.log;
  console.log = (line: string) => { lines.push(line); };
  try { await expect(handler({ payload: { day: "2999-12-31" } })).rejects.toThrow("YYYY-MM-DD"); } finally { console.log = log; }
  expect(lines).toEqual([JSON.stringify({ kind: "error", name: "Error" })]);
});

// The template is read as text (as src/aws-config-check.test.ts does): the statements the role gets, not the deployed role.
function resource(text: string, name: string) {
  const start = text.indexOf(`\n  ${name}:\n`) + 1;
  expect(start).toBeGreaterThan(0);
  const next = text.slice(start + 1).search(/\n {2}\S/);
  return text.slice(start, next < 0 ? undefined : start + 1 + next);
}
test("ロール: Stats may only read the three groups and write its stats stream; Host and WebRole get no raw-log read", () => {
  const template = readFileSync(new URL("../aws/template.yaml", import.meta.url), "utf8");
  const stats = resource(template, "Stats");
  // The role's whole grant, compared as written: any added action, resource, statement or named policy (whatever its YAML spelling)
  // changes this text. No other key names a role or a policy.
  const policies = stats.slice(stats.indexOf("      Policies:\n"), stats.indexOf("      Events:\n")).split("\n").filter(line => !/^\s*#/.test(line)).join("\n");
  expect(policies).toBe([
    "      Policies:",
    "        - Version: '2012-10-17'",
    "          Statement:",
    "            - Effect: Allow",
    "              Action: [\"logs:FilterLogEvents\"]",
    "              Resource:",
    "                - !Sub 'arn:${AWS::Partition}:logs:us-east-1:${AWS::AccountId}:log-group:/capsule-host/${AWS::StackName}/cdn:*'",
    "                - !GetAtt WebLogs.Arn",
    "                - !GetAtt Logs.Arn",
    "            - Effect: Allow",
    "              Action: [\"logs:CreateLogStream\", \"logs:PutLogEvents\"]",
    "              Resource: !Sub 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:${StatsLogs}:log-stream:*'",
    "",
  ].join("\n"));
  expect(stats.match(/^ {6}(?:Policies|Role|ManagedPolicyArns):/gm)).toEqual(["      Policies:"]);
  expect(resource(template, "Host")).not.toContain("logs:FilterLogEvents");
  expect(resource(template, "WebRole")).not.toContain("logs:FilterLogEvents");
  // The dev boundary reads the dev groups only (any region: the cdn group is in us-east-1).
  const dev = readFileSync(new URL("../aws/dev-agent.yaml", import.meta.url), "utf8");
  // The StatsRead statement as written, whole: one action, the two dev groups, nothing more.
  const sid = dev.slice(dev.indexOf("          - Sid: StatsRead"), dev.indexOf("  # What CloudFormation runs"));
  expect(sid).toBe([
    "          - Sid: StatsRead",
    "            Effect: Allow",
    "            Action: logs:FilterLogEvents",
    "            Resource:",
    "              - !Sub 'arn:${AWS::Partition}:logs:*:${AWS::AccountId}:log-group:/aws/lambda/capsule-host-dev-*'",
    "              - !Sub 'arn:${AWS::Partition}:logs:*:${AWS::AccountId}:log-group:/capsule-host/capsule-host-dev/*'",
    "",
  ].join("\n"));
});
