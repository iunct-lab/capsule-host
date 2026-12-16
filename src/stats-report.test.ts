import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { daysToPrint, latestPerDay, report } from "./stats-report";
import type { DayStats } from "./log-stats";

const reader = readFileSync(new URL("../aws/stats-reader.yaml", import.meta.url), "utf8");
const template = readFileSync(new URL("../aws/template.yaml", import.meta.url), "utf8");

const zero = () => ({ "2xx": 0, "3xx": 0, "4xx": 0, "5xx": 0, other: 0 });
const stat = (day: string, requests: number): DayStats => ({
  v: 1, day, requests, actions: { view: { ...zero(), "2xx": requests } }, status: { ...zero(), "2xx": requests }, refused: { "rate:ip": 2 },
  errors: 0, sweepFailed: 0, assistFailed: 0, ms: { p50: 12, p95: 90 },
});

test("権限: the reader role reads the stats group's two calls and nothing else, and only the trusted principal may assume it", () => {
  // Every Action in the file: the policy's two reads and the trust's AssumeRole, nothing more.
  const actions = [...reader.matchAll(/^\s*Action: (.+)$/gm)].flatMap(m => m[1]!.replace(/[[\]]/g, "").split(",").map(s => s.trim())).sort();
  expect(actions).toEqual(["logs:FilterLogEvents", "logs:GetLogEvents", "sts:AssumeRole"]);
  // The one resource: the stats group of the stack, streams included, and nothing else.
  const resources = [...reader.matchAll(/^\s*Resource: (.+)$/gm)].map(m => m[1]);
  expect(resources).toEqual(["!Sub 'arn:${AWS::Partition}:logs:${AWS::Region}:${AWS::AccountId}:log-group:/capsule-host/${StackName}/stats:*'"]);
  const policy = reader.slice(reader.indexOf("Policies:"), reader.indexOf("Outputs:"));
  expect(policy).not.toMatch(/cdn|web|lambda|dynamodb|s3:|ssm:|Resource: '\*'|Resource: "\*"/);
  // Two statements in the file (the trust and the read), and no list written as block items, managed policy or second policy.
  expect(reader.match(/Effect:/g)).toHaveLength(2);
  expect(reader.match(/PolicyName:/g)).toHaveLength(1);
  expect(reader).not.toMatch(/ManagedPolicyArns|^\s*-\s+['"]?(?:[a-z0-9]+:|\*|!Sub|arn:)/m);
  // Trust: the one principal named at deploy time, and no service or account-wide principal.
  expect([...reader.matchAll(/Principal: (.+)$/gm)].map(m => m[1])).toEqual(["{ AWS: !Ref TrustedPrincipalArn }"]);
  expect(reader).toContain("RoleName: !Sub 'capsule-host-stats-reader-${StackName}'");
  // The group the policy names is the one the Stats function writes (aws/template.yaml).
  expect(template).toContain("LogGroupName: !Sub '/capsule-host/${AWS::StackName}/stats'");
});

test("集計なし: a day with no line reads as 集計なし, and a day written twice keeps the later line", () => {
  const messages = [
    JSON.stringify(stat("2026-12-10", 4)),
    JSON.stringify(stat("2026-12-10", 9)),
    JSON.stringify(stat("2026-12-12", 3)),
  ];
  const stats = latestPerDay(messages);
  const lines = report(stats, ["2026-12-10", "2026-12-11", "2026-12-12"]);
  expect(lines[0]?.startsWith("2026-12-10: 要求 9 件")).toBe(true);
  expect(lines).toContain("2026-12-11: 集計なし");
  expect(lines.filter(l => l.startsWith("2026-12-10: "))).toHaveLength(1);
  expect(lines.some(l => l.startsWith("2026-12-12: 要求 3 件"))).toBe(true);
  // A line that is not a DayStats is skipped, and a message's extra keys are never printed.
  const extra = latestPerDay([JSON.stringify({ ...stat("2026-12-11", 1), ip: "203.0.113.9" }), "not json", JSON.stringify({ v: 2, day: "2026-12-11" })]);
  const printed = report(extra, ["2026-12-11"]).join("\n");
  expect(printed).toContain("2026-12-11: 要求 1 件");
  expect(printed).not.toContain("203.0.113.9");
});

test("今日: today's line is printed after the days only when the stats group already holds it", () => {
  const list = ["2026-12-13", "2026-12-14"];
  const before = latestPerDay([JSON.stringify(stat("2026-12-13", 4))]);
  expect(daysToPrint(before, list, "2026-12-15")).toEqual(list);
  expect(report(before, daysToPrint(before, list, "2026-12-15")).join("\n")).not.toContain("2026-12-15");
  const today = latestPerDay([JSON.stringify(stat("2026-12-13", 4)), JSON.stringify(stat("2026-12-15", 2))]);
  expect(daysToPrint(today, list, "2026-12-15")).toEqual([...list, "2026-12-15"]);
  expect(report(today, daysToPrint(today, list, "2026-12-15")).some(l => l.startsWith("2026-12-15: 要求 2 件"))).toBe(true);
});
